import {
  parseAgentStreamChunk,
  type AgentLoginSession,
  type AgentPromptRequest,
  type AgentModel,
  type AgentPromptResponse,
  type AgentProviderKind,
  type AgentProviderStatus,
  type AgentStreamEvent,
} from "./agents.ts";
import { observatoryCameraStreamUrl } from "./camera.ts";
import type {
  ObservatoryAutoSetupResult,
  ObservatoryCameraServerAction,
  ObservatoryCameraServerStatus,
  ObservatoryDiscoveryReport,
  ObservatoryEquipmentCommand,
  ObservatoryGuiding,
  ObservatoryImageResult,
  ObservatoryRigSummary,
  ObservatorySequenceCommand,
  ObservatoryStatus,
} from "./observatory.ts";
import type { ObservatorySequence, ObservatorySettings, SessionOutline } from "./settings.ts";
import type {
  NightPlan,
  NightPlanQuery,
  ObservatoryTargetKind,
  ObservatoryTargetSort,
  ObservatoryTargets,
} from "./targets.ts";

export interface NodeHealthResponse {
  readonly ok: boolean;
  readonly version: string;
  readonly rigs: ReadonlyArray<ObservatoryRigSummary>;
  readonly webServed?: boolean | undefined;
}

export interface ObservatoryTargetsQuery {
  readonly kinds?: ReadonlyArray<ObservatoryTargetKind> | undefined;
  readonly query?: string | undefined;
  readonly sort?: ObservatoryTargetSort | undefined;
  readonly minAltitudeDeg?: number | undefined;
  readonly limit?: number | undefined;
}

export type MountCommandPayload =
  | { readonly action: "home" | "park" | "unpark" | "stop" }
  | {
      readonly action: "slew";
      readonly target: { readonly name: string; readonly raDeg: number; readonly decDeg: number };
      readonly center?: boolean | undefined;
    };

export class MissionControlClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "MissionControlClientError";
    this.status = status;
    this.code = code;
  }
}

export interface MissionControlClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

export interface MissionControlClient {
  readonly baseUrl: string;
  readonly health: (signal?: AbortSignal) => Promise<NodeHealthResponse>;
  readonly status: (rigId?: string, signal?: AbortSignal) => Promise<ObservatoryStatus>;
  readonly guiding: (
    rigId?: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly guiding?: ObservatoryGuiding }>;
  readonly image: (
    index: number,
    options?: { readonly rigId?: string; readonly retry?: boolean; readonly signal?: AbortSignal },
  ) => Promise<ObservatoryImageResult>;
  readonly targets: (
    query: ObservatoryTargetsQuery,
    rigId?: string,
    signal?: AbortSignal,
  ) => Promise<ObservatoryTargets>;
  readonly nightPlan: (query: NightPlanQuery, rigId?: string, signal?: AbortSignal) => Promise<NightPlan>;
  readonly resolveTarget: (
    name: string,
    rigId?: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly name: string; readonly raDeg: number; readonly decDeg: number }>;
  readonly profiles: (
    rigId?: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly profiles: ReadonlyArray<{ readonly id: string; readonly name: string }> }>;
  readonly detectNina: (signal?: AbortSignal) => Promise<{ readonly paths: ReadonlyArray<string> }>;
  readonly discover: (signal?: AbortSignal) => Promise<ObservatoryDiscoveryReport>;
  readonly autoSetup: (options?: { readonly replace?: boolean }) => Promise<ObservatoryAutoSetupResult>;
  readonly readSequence: (rigId?: string, signal?: AbortSignal) => Promise<{ readonly sequence: unknown }>;
  readonly sequenceCommand: (
    command: ObservatorySequenceCommand,
    rigId?: string,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }>;
  readonly loadSequence: (
    sequence: ObservatorySequence,
    options?: { readonly rigId?: string; readonly save?: boolean },
  ) => Promise<{ readonly loaded: string; readonly outline: SessionOutline }>;
  readonly mountCommand: (
    payload: MountCommandPayload,
    rigId?: string,
  ) => Promise<{ readonly result: string }>;
  readonly equipmentCommand: (
    command: ObservatoryEquipmentCommand,
    rigId?: string,
  ) => Promise<
    | { readonly ok: true; readonly message?: string }
    | { readonly ok: false; readonly detail: string }
  >;
  readonly cameraServer: (
    action: ObservatoryCameraServerAction,
  ) => Promise<ObservatoryCameraServerStatus>;
  readonly getConfig: (signal?: AbortSignal) => Promise<{ readonly observatory: ObservatorySettings }>;
  readonly patchConfig: (
    patch: Partial<Omit<ObservatorySettings, "defaultRigId">> & { readonly defaultRigId?: string | null },
  ) => Promise<{ readonly observatory: ObservatorySettings }>;
  readonly issueCameraStreamTicket: (
    signal?: AbortSignal,
  ) => Promise<{ readonly ticket: string; readonly expiresInMs: number }>;
  readonly createCameraStreamUrl: (rigId?: string, signal?: AbortSignal) => Promise<string>;
}

function createRequester(options: MissionControlClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  const buildUrl = (
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
  ): string => {
    const url = new URL(`${baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  };

  const requestJson = async <T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    opts?: {
      readonly params?: Record<string, string | number | boolean | undefined>;
      readonly body?: unknown;
      readonly auth?: boolean;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<T> => {
    const headers: Record<string, string> = {};
    if (opts?.auth !== false) {
      headers["authorization"] = `Bearer ${options.token}`;
    }
    if (opts?.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await fetchImpl(buildUrl(path, opts?.params), {
      method,
      headers,
      ...(opts?.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | undefined;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      const code = typeof parsed?.["error"] === "string" ? parsed["error"] : `http_${response.status}`;
      const detail =
        typeof parsed?.["detail"] === "string"
          ? parsed["detail"]
          : text || `Request failed with HTTP ${response.status}`;
      throw new MissionControlClientError(response.status, code, detail);
    }
    return (parsed ?? {}) as T;
  };

  return { baseUrl, fetchImpl, buildUrl, requestJson };
}

/**
 * A rig node's own API. Apps reach it through the Mission Control server's relay
 * (`ServerClient.rig`), which adds the node's token.
 */
export function createMissionControlClient(
  options: MissionControlClientOptions,
): MissionControlClient {
  const { baseUrl, requestJson } = createRequester(options);
  return {
    baseUrl,
    health: (signal) => requestJson("GET", "/health", { auth: false, signal }),
    status: (rigId, signal) =>
      requestJson("GET", "/api/observatory/status", {
        params: { rig: rigId },
        signal,
      }),
    guiding: (rigId, signal) =>
      requestJson("GET", "/api/observatory/guiding", {
        params: { rig: rigId },
        signal,
      }),
    image: (index, opts) =>
      requestJson("GET", "/api/observatory/image", {
        params: {
          index,
          rig: opts?.rigId,
          retry: opts?.retry ? "1" : undefined,
        },
        signal: opts?.signal,
      }),
    targets: (query, rigId, signal) =>
      requestJson("GET", "/api/observatory/targets", {
        params: {
          rig: rigId,
          kinds: query.kinds && query.kinds.length > 0 ? query.kinds.join(",") : undefined,
          query: query.query?.trim() || undefined,
          sort: query.sort,
          minAltitudeDeg: query.minAltitudeDeg,
          limit: query.limit,
        },
        signal,
      }),
    nightPlan: (query, rigId, signal) =>
      requestJson("POST", "/api/observatory/night-plan", {
        params: { rig: rigId },
        body: query,
        signal,
      }),
    resolveTarget: (name, rigId, signal) =>
      requestJson("GET", "/api/observatory/target", {
        params: { name, rig: rigId },
        signal,
      }),
    profiles: (rigId, signal) =>
      requestJson("GET", "/api/observatory/profiles", {
        params: { rig: rigId },
        signal,
      }),
    detectNina: (signal) => requestJson("GET", "/api/observatory/detect", { signal }),
    discover: (signal) => requestJson("GET", "/api/observatory/discover", { signal }),
    autoSetup: (opts) =>
      requestJson("POST", "/api/observatory/auto-setup", {
        body: { replace: opts?.replace === true },
      }),
    readSequence: (rigId, signal) =>
      requestJson("GET", "/api/observatory/sequence-state", {
        params: { rig: rigId },
        signal,
      }),
    sequenceCommand: (command, rigId) =>
      requestJson("POST", "/api/observatory/sequence", {
        params: { rig: rigId },
        body: command,
      }),
    loadSequence: (sequence, opts) =>
      requestJson("POST", "/api/observatory/sequence-load", {
        params: { rig: opts?.rigId },
        body: { sequence, save: opts?.save ?? true },
      }),
    mountCommand: (payload, rigId) =>
      requestJson("POST", "/api/observatory/mount", {
        params: { rig: rigId },
        body: payload,
      }),
    equipmentCommand: (command, rigId) =>
      requestJson("POST", "/api/observatory/equipment", {
        params: { rig: rigId },
        body: command,
      }),
    cameraServer: (action) =>
      requestJson("POST", "/api/observatory/camera-server", {
        body: { action },
      }),
    getConfig: (signal) => requestJson("GET", "/api/observatory/config", { signal }),
    patchConfig: (patch) =>
      requestJson("PATCH", "/api/observatory/config", {
        body: { observatory: patch },
      }),
    issueCameraStreamTicket: (signal) =>
      requestJson("POST", "/api/observatory/ws-ticket", { signal }),
    createCameraStreamUrl: async (rigId, signal) => {
      const { ticket } = await requestJson<{ readonly ticket: string }>(
        "POST",
        "/api/observatory/ws-ticket",
        { signal },
      );
      return observatoryCameraStreamUrl({ baseUrl, wsTicket: ticket, rigId });
    },
  };
}

export interface ServerHealthResponse {
  readonly ok: boolean;
  readonly version: string;
  /** `server` for a Mission Control server, `node` for a rig node (older nodes omit it). */
  readonly role?: "server" | "node" | undefined;
}

/** A rig PC the server has paired, with what it reported just now. */
export interface PairedNode {
  readonly id: string;
  readonly url: string;
  readonly reachable: boolean;
  readonly version?: string | undefined;
  readonly rigs: ReadonlyArray<ObservatoryRigSummary>;
  readonly error?: string | undefined;
}

/** The Mission Control server: paired rig PCs, the relay to each, and the AI agents. */
export interface ServerClient {
  readonly baseUrl: string;
  readonly health: (signal?: AbortSignal) => Promise<ServerHealthResponse>;
  readonly listNodes: (signal?: AbortSignal) => Promise<{ readonly nodes: ReadonlyArray<PairedNode> }>;
  /** `url` may be the node's whole pairing link, in which case `token` can be left out. */
  readonly pairNode: (url: string, token?: string) => Promise<{ readonly node: PairedNode }>;
  readonly forgetNode: (nodeId: string) => Promise<{ readonly ok: boolean }>;
  /** The given rig PC's API, relayed through this server. */
  readonly rig: (nodeId: string) => MissionControlClient;
  readonly listAgentProviders: (
    signal?: AbortSignal,
  ) => Promise<{ readonly providers: ReadonlyArray<AgentProviderStatus> }>;
  readonly listAgentModels: (provider: AgentProviderKind, signal?: AbortSignal) => Promise<{ readonly models: ReadonlyArray<AgentModel> }>;
  readonly startAgentLogin: (provider: AgentProviderKind) => Promise<AgentLoginSession>;
  readonly getAgentLogin: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<AgentLoginSession>;
  readonly cancelAgentLogin: (sessionId: string) => Promise<AgentLoginSession>;
  readonly logoutAgent: (
    provider: AgentProviderKind,
  ) => Promise<{ readonly ok: boolean; readonly detail?: string }>;
  readonly promptAgent: (request: AgentPromptRequest) => Promise<AgentPromptResponse>;
  /** Runs a turn, calling `onEvent` as text and tool use arrive; resolves after the last event. */
  readonly streamAgentPrompt: (
    request: AgentPromptRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export function createServerClient(options: MissionControlClientOptions): ServerClient {
  const { baseUrl, fetchImpl, buildUrl, requestJson } = createRequester(options);
  const rigClients = new Map<string, MissionControlClient>();
  return {
    baseUrl,
    health: (signal) => requestJson("GET", "/health", { auth: false, signal }),
    listNodes: (signal) => requestJson("GET", "/api/nodes", { signal }),
    pairNode: (url, token) =>
      requestJson("POST", "/api/nodes", { body: token ? { url, token } : { url } }),
    forgetNode: async (nodeId) => {
      const result = await requestJson<{ readonly ok: boolean }>("DELETE", `/api/nodes/${encodeURIComponent(nodeId)}`);
      if (result.ok) rigClients.delete(nodeId);
      return result;
    },
    rig: (nodeId) => {
      const cached = rigClients.get(nodeId);
      if (cached) return cached;
      const client = createMissionControlClient({
        ...options,
        baseUrl: `${baseUrl}/api/nodes/${encodeURIComponent(nodeId)}`,
      });
      rigClients.set(nodeId, client);
      return client;
    },
    listAgentProviders: (signal) => requestJson("GET", "/api/agents/providers", { signal }),
    listAgentModels: (provider, signal) => requestJson("GET", `/api/agents/providers/${provider}/models`, { signal }),
    startAgentLogin: (provider) =>
      requestJson("POST", "/api/agents/login", {
        body: { provider },
      }),
    getAgentLogin: (sessionId, signal) =>
      requestJson("GET", `/api/agents/login/${encodeURIComponent(sessionId)}`, { signal }),
    cancelAgentLogin: (sessionId) =>
      requestJson("DELETE", `/api/agents/login/${encodeURIComponent(sessionId)}`),
    logoutAgent: (provider) =>
      requestJson("POST", "/api/agents/logout", {
        body: { provider },
      }),
    promptAgent: (request) =>
      requestJson("POST", "/api/agents/prompt", {
        body: request,
      }),
    streamAgentPrompt: async (request, onEvent, signal) => {
      const response = await fetchImpl(buildUrl("/api/agents/prompt/stream"), {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) {
        const text = await response.text();
        let detail = text || `Request failed with HTTP ${response.status}`;
        let code = `http_${response.status}`;
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (typeof parsed["detail"] === "string") detail = parsed["detail"];
          if (typeof parsed["error"] === "string") code = parsed["error"];
        } catch {
          // Not JSON; keep the raw text.
        }
        throw new MissionControlClientError(response.status, code, detail);
      }
      const reader = response.body?.getReader();
      if (!reader) {
        // Without a readable body (some native fetches), events arrive together at the end.
        for (const event of parseAgentStreamChunk(`${await response.text()}\n`).events) {
          onEvent(event);
        }
        return;
      }
      const decoder = new TextDecoder();
      let buffered = "";
      for (;;) {
        const { done, value } = await reader.read();
        buffered += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
        const parsed = parseAgentStreamChunk(buffered);
        buffered = parsed.rest;
        for (const event of parsed.events) onEvent(event);
        if (done) return;
      }
    },
  };
}
