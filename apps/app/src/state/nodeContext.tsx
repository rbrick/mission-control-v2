import {
  createMissionControlClient,
  type MissionControlClient,
  type NodeHealthResponse,
} from "@mission-control/protocol/client";
import type { ObservatoryStatus } from "@mission-control/protocol/observatory";
import type { ObservatorySettings } from "@mission-control/protocol/settings";
import { fetch as expoFetch } from "expo/fetch";
import * as React from "react";
import { Platform } from "react-native";

import { parseConnectHash } from "../lib/connectLink";
import { addNode, EMPTY_FLEET, normalizeNode, removeNode as without } from "../lib/fleet";
import {
  loadFleet,
  saveFleet,
  type SavedFleet,
  type SavedNodeConnection,
} from "../lib/storage";

/** What the app last heard from a paired node: its rigs, or why it couldn't be reached. */
export interface NodeReachability {
  readonly health: NodeHealthResponse | null;
  readonly error: string | null;
}

export interface NodeContextValue {
  readonly hydrated: boolean;
  /** Every paired node (one per rig PC). */
  readonly nodes: ReadonlyArray<SavedNodeConnection>;
  readonly reachability: Readonly<Record<string, NodeReachability>>;
  /** The node being driven right now. */
  readonly connection: SavedNodeConnection | null;
  readonly client: MissionControlClient | null;
  readonly health: NodeHealthResponse | null;
  readonly suggestedOriginUrl: string | null;
  readonly activeRigId: string | undefined;
  readonly setActiveRigId: (rigId: string | undefined) => void;
  readonly status: ObservatoryStatus | null;
  readonly config: ObservatorySettings | null;
  readonly statusLoading: boolean;
  readonly statusError: string | null;
  readonly autoConnectError: string | null;
  /** Pairs a node (or re-pairs it with a new token) and switches to it. */
  readonly connect: (connection: SavedNodeConnection) => Promise<void>;
  /** Switches to a rig, on whichever paired node runs it. */
  readonly selectRig: (baseUrl: string, rigId?: string) => void;
  readonly removeNode: (baseUrl: string) => void;
  readonly refreshStatus: () => Promise<void>;
  readonly refreshConfig: () => Promise<void>;
}

const NodeContext = React.createContext<NodeContextValue | null>(null);

const STATUS_POLL_MS = 5_000;
const FLEET_POLL_MS = 15_000;

/** React Native's built-in fetch buffers whole responses; Expo's streams them, so agent replies appear as they're written. */
const streamingFetch =
  Platform.OS === "web" ? undefined : (expoFetch as unknown as typeof globalThis.fetch);

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function NodeProvider({ children }: { readonly children: React.ReactNode }) {
  const [hydrated, setHydrated] = React.useState(false);
  const [fleet, setFleet] = React.useState<SavedFleet>(EMPTY_FLEET);
  const [reachability, setReachability] = React.useState<Record<string, NodeReachability>>({});
  const [suggestedOriginUrl, setSuggestedOriginUrl] = React.useState<string | null>(null);
  const [activeRigId, setActiveRigId] = React.useState<string | undefined>(undefined);
  const [status, setStatus] = React.useState<ObservatoryStatus | null>(null);
  const [config, setConfig] = React.useState<ObservatorySettings | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [autoConnectError, setAutoConnectError] = React.useState<string | null>(null);

  const fleetRef = React.useRef(fleet);
  const commitFleet = React.useCallback((next: SavedFleet) => {
    fleetRef.current = next;
    setFleet(next);
    void saveFleet(next);
  }, []);

  const connection = React.useMemo(
    () => fleet.nodes.find((node) => node.baseUrl === fleet.activeBaseUrl) ?? null,
    [fleet],
  );

  const client = React.useMemo(
    () =>
      connection
        ? createMissionControlClient({
            baseUrl: connection.baseUrl,
            token: connection.token,
            fetch: streamingFetch,
          })
        : null,
    [connection],
  );

  // Replies from a node the user has switched away from must not land on the new one.
  const clientRef = React.useRef(client);
  clientRef.current = client;
  const statusRequest = React.useRef(0);

  const resetActiveNodeState = () => {
    setStatus(null);
    setConfig(null);
    setStatusError(null);
    setAutoConnectError(null);
  };

  /** Checks a node answers with this token before it joins the fleet. */
  const pair = React.useCallback(
    async (next: SavedNodeConnection) => {
      const clean = normalizeNode(next);
      const testClient = createMissionControlClient(clean);
      const nextHealth = await testClient.health();
      const nextConfig = await testClient.getConfig();
      const nextStatus = await testClient.status(nextConfig.observatory.defaultRigId);
      commitFleet(addNode(fleetRef.current, clean));
      setReachability((prev) => ({ ...prev, [clean.baseUrl]: { health: nextHealth, error: null } }));
      setConfig(nextConfig.observatory);
      setActiveRigId(nextStatus.rigId ?? nextConfig.observatory.defaultRigId);
      setStatus(nextStatus);
      setStatusError(null);
      setAutoConnectError(null);
    },
    [commitFleet],
  );

  React.useEffect(() => {
    let active = true;
    void (async () => {
      const saved = await loadFleet();
      if (!active) return;
      fleetRef.current = saved;
      setFleet(saved);
      setActiveRigId(saved.activeRigId);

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
            await pair(hashConnect);
          } catch (cause) {
            if (active) setAutoConnectError(errorText(cause));
          }
        } else {
          const origin = globalThis.location.origin;
          try {
            const res = await fetch(`${origin}/health`);
            if (res.ok && ((await res.json()) as NodeHealthResponse).ok && active) {
              setSuggestedOriginUrl(origin);
            }
          } catch {
            // Dev server or non-node origin: ignore.
          }
        }
      }
      if (active) setHydrated(true);
    })();
    return () => {
      active = false;
    };
  }, [pair]);

  // Every paired node is checked so the rig switcher shows which rig PCs are up.
  React.useEffect(() => {
    if (fleet.nodes.length === 0) return;
    const abort = new AbortController();
    const check = () => {
      for (const node of fleet.nodes) {
        void createMissionControlClient(node)
          .health()
          .then(
            (health): NodeReachability => ({ health, error: null }),
            (cause: unknown): NodeReachability => ({ health: null, error: errorText(cause) }),
          )
          .then((result) => {
            if (!abort.signal.aborted) {
              setReachability((prev) => ({ ...prev, [node.baseUrl]: result }));
            }
          });
      }
    };
    check();
    const timer = setInterval(check, FLEET_POLL_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [fleet.nodes]);

  const refreshConfig = React.useCallback(async () => {
    if (!client) return;
    try {
      const res = await client.getConfig();
      if (clientRef.current !== client) return;
      setConfig(res.observatory);
      if (res.observatory.defaultRigId && activeRigId === undefined) {
        setActiveRigId(res.observatory.defaultRigId);
      }
    } catch {
      // Errors surfaced via status polling.
    }
  }, [client, activeRigId]);

  const refreshStatus = React.useCallback(async () => {
    if (!client) return;
    const request = ++statusRequest.current;
    setStatusLoading(true);
    try {
      const next = await client.status(activeRigId);
      if (request !== statusRequest.current) return;
      setStatus(next);
      setStatusError(null);
      if (next.rigId && activeRigId === undefined) {
        setActiveRigId(next.rigId);
      }
    } catch (error) {
      if (request === statusRequest.current) setStatusError(errorText(error));
    } finally {
      setStatusLoading(false);
    }
  }, [client, activeRigId]);

  React.useEffect(() => {
    if (!client) {
      resetActiveNodeState();
      return;
    }
    void refreshConfig();
    void refreshStatus();
    const timer = setInterval(() => {
      void refreshStatus();
    }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [client, refreshConfig, refreshStatus]);

  const selectRig = React.useCallback(
    (baseUrl: string, rigId?: string) => {
      const current = fleetRef.current;
      if (!current.nodes.some((node) => node.baseUrl === baseUrl)) return;
      if (current.activeBaseUrl !== baseUrl) resetActiveNodeState();
      commitFleet({ nodes: current.nodes, activeBaseUrl: baseUrl, activeRigId: rigId });
      // The last rig's status must not show under the new rig's name while it loads.
      setStatus(null);
      setActiveRigId(rigId);
    },
    [commitFleet],
  );

  const removeNode = React.useCallback(
    (baseUrl: string) => {
      const current = fleetRef.current;
      if (current.activeBaseUrl === baseUrl) {
        resetActiveNodeState();
        setActiveRigId(undefined);
      }
      commitFleet(without(current, baseUrl));
      setReachability(({ [baseUrl]: _removed, ...rest }) => rest);
    },
    [commitFleet],
  );

  const value: NodeContextValue = {
    hydrated,
    nodes: fleet.nodes,
    reachability,
    connection,
    client,
    health: connection ? (reachability[connection.baseUrl]?.health ?? null) : null,
    suggestedOriginUrl,
    activeRigId,
    setActiveRigId,
    status,
    config,
    statusLoading,
    statusError,
    autoConnectError,
    connect: pair,
    selectRig,
    removeNode,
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
