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
import {
  loadNodeConnection,
  saveNodeConnection,
  type SavedNodeConnection,
} from "../lib/storage";

export interface NodeContextValue {
  readonly hydrated: boolean;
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
  readonly connect: (connection: SavedNodeConnection) => Promise<void>;
  readonly disconnect: () => Promise<void>;
  readonly refreshStatus: () => Promise<void>;
  readonly refreshConfig: () => Promise<void>;
}

const NodeContext = React.createContext<NodeContextValue | null>(null);

const STATUS_POLL_MS = 5_000;

/** React Native's built-in fetch buffers whole responses; Expo's streams them, so agent replies appear as they're written. */
const streamingFetch =
  Platform.OS === "web" ? undefined : (expoFetch as unknown as typeof globalThis.fetch);

export function NodeProvider({ children }: { readonly children: React.ReactNode }) {
  const [hydrated, setHydrated] = React.useState(false);
  const [connection, setConnection] = React.useState<SavedNodeConnection | null>(null);
  const [suggestedOriginUrl, setSuggestedOriginUrl] = React.useState<string | null>(null);
  const [health, setHealth] = React.useState<NodeHealthResponse | null>(null);
  const [activeRigId, setActiveRigId] = React.useState<string | undefined>(undefined);
  const [status, setStatus] = React.useState<ObservatoryStatus | null>(null);
  const [config, setConfig] = React.useState<ObservatorySettings | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [autoConnectError, setAutoConnectError] = React.useState<string | null>(null);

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

  React.useEffect(() => {
    let active = true;
    void (async () => {
      let hashConnect: SavedNodeConnection | null = null;
      if (Platform.OS === "web" && typeof globalThis.location !== "undefined") {
        hashConnect = parseConnectHash(globalThis.location.hash, globalThis.location.origin);
        if (hashConnect && typeof globalThis.history !== "undefined") {
          globalThis.history.replaceState(
            null,
            "",
            globalThis.location.pathname + globalThis.location.search,
          );
        }
      }

      if (hashConnect) {
        try {
          const testClient = createMissionControlClient(hashConnect);
          const nextHealth = await testClient.health();
          const nextConfig = await testClient.getConfig();
          const nextStatus = await testClient.status(nextConfig.observatory.defaultRigId);
          await saveNodeConnection(hashConnect);
          if (!active) return;
          setSuggestedOriginUrl(hashConnect.baseUrl);
          setConnection(hashConnect);
          setHealth(nextHealth);
          setConfig(nextConfig.observatory);
          setActiveRigId(nextStatus.rigId ?? nextConfig.observatory.defaultRigId);
          setStatus(nextStatus);
          setStatusError(null);
          setAutoConnectError(null);
          setHydrated(true);
          return;
        } catch (cause) {
          if (active) {
            setSuggestedOriginUrl(hashConnect.baseUrl);
            setAutoConnectError(cause instanceof Error ? cause.message : String(cause));
          }
        }
      }

      const saved = await loadNodeConnection();
      if (!active) return;
      if (saved) setConnection(saved);
      if (Platform.OS === "web" && typeof globalThis.location !== "undefined") {
        const origin = globalThis.location.origin;
        try {
          const res = await fetch(`${origin}/health`);
          if (res.ok) {
            const parsed = (await res.json()) as NodeHealthResponse;
            if (active && parsed.ok) {
              setSuggestedOriginUrl(origin);
            }
          }
        } catch {
          // Dev server or non-node origin: ignore.
        }
      }
      if (active) setHydrated(true);
    })();
    return () => {
      active = false;
    };
  }, []);

  const refreshConfig = React.useCallback(async () => {
    if (!client) return;
    try {
      const res = await client.getConfig();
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
    setStatusLoading(true);
    try {
      const next = await client.status(activeRigId);
      setStatus(next);
      setStatusError(null);
      if (next.rigId && activeRigId === undefined) {
        setActiveRigId(next.rigId);
      }
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : String(error));
    } finally {
      setStatusLoading(false);
    }
  }, [client, activeRigId]);

  React.useEffect(() => {
    if (!client) {
      setStatus(null);
      setConfig(null);
      setHealth(null);
      setStatusError(null);
      return;
    }
    let canceled = false;
    void client
      .health()
      .then((res) => {
        if (!canceled) setHealth(res);
      })
      .catch(() => undefined);
    void refreshConfig();
    void refreshStatus();
    const timer = setInterval(() => {
      void refreshStatus();
    }, STATUS_POLL_MS);
    return () => {
      canceled = true;
      clearInterval(timer);
    };
  }, [client, refreshConfig, refreshStatus]);

  const connect = React.useCallback(async (next: SavedNodeConnection) => {
    const clean: SavedNodeConnection = {
      baseUrl: next.baseUrl.trim().replace(/\/+$/, ""),
      token: next.token.trim(),
    };
    const testClient = createMissionControlClient(clean);
    const nextHealth = await testClient.health();
    const nextConfig = await testClient.getConfig();
    const nextStatus = await testClient.status(nextConfig.observatory.defaultRigId);
    await saveNodeConnection(clean);
    setConnection(clean);
    setHealth(nextHealth);
    setConfig(nextConfig.observatory);
    setActiveRigId(nextStatus.rigId ?? nextConfig.observatory.defaultRigId);
    setStatus(nextStatus);
    setStatusError(null);
    setAutoConnectError(null);
  }, []);

  const disconnect = React.useCallback(async () => {
    await saveNodeConnection(null);
    setConnection(null);
    setHealth(null);
    setConfig(null);
    setStatus(null);
    setActiveRigId(undefined);
    setStatusError(null);
    setAutoConnectError(null);
  }, []);

  const value: NodeContextValue = {
    hydrated,
    connection,
    client,
    health,
    suggestedOriginUrl,
    activeRigId,
    setActiveRigId,
    status,
    config,
    statusLoading,
    statusError,
    autoConnectError,
    connect,
    disconnect,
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
