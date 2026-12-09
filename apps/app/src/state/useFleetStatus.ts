import type { MissionControlClient } from "@mission-control/protocol/client";
import type { ObservatoryStatus } from "@mission-control/protocol/observatory";
import * as React from "react";

import { fleetRigKey } from "../lib/fleet";
import { useNode } from "./nodeContext";

const FLEET_POLL_MS = 10_000;

export interface FleetRig {
  /** `nodeId/rigId`, or just the node id while it has no rigs. */
  readonly key: string;
  readonly nodeId: string;
  readonly rigId: string | undefined;
  readonly name: string;
  readonly provider: string | undefined;
  readonly client: MissionControlClient;
  readonly status: ObservatoryStatus | null;
  readonly error: string | null;
}

/**
 * Every rig on every paired rig PC, each with its latest status. The active rig reuses the
 * status the rig page already polls rather than asking twice.
 */
export function useFleetStatus(enabled: boolean): ReadonlyArray<FleetRig> {
  const { server, nodes, activeRigKey, status: activeStatus, statusError: activeError } = useNode();
  const [statuses, setStatuses] = React.useState<
    ReadonlyMap<string, { status: ObservatoryStatus | null; error: string | null }>
  >(() => new Map());

  const rigs = React.useMemo((): ReadonlyArray<Omit<FleetRig, "status" | "error"> & { unreachable: string | null }> => {
    if (!server || !nodes) return [];
    return nodes.flatMap((node): Array<Omit<FleetRig, "status" | "error"> & { unreachable: string | null }> => {
      const client = server.rig(node.id);
      if (node.rigs.length === 0) {
        return [{ key: node.id, nodeId: node.id, rigId: undefined, name: "New telescope connection", provider: undefined, client, unreachable: node.reachable ? null : node.error ?? "Not reachable" }];
      }
      return node.rigs.map((rig) => ({
        key: fleetRigKey(node.id, rig.id)!,
        nodeId: node.id,
        rigId: rig.id,
        name: rig.name,
        provider: rig.provider,
        client,
        unreachable: node.reachable ? null : node.error ?? "Not reachable",
      }));
    });
  }, [server, nodes]);
  const polling = React.useRef({ rigs, activeRigKey });
  polling.current = { rigs, activeRigKey };
  const hasRigs = rigs.length > 0;

  React.useEffect(() => {
    if (!enabled || !hasRigs) return;
    const abort = new AbortController();
    const pending = new Set<string>();
    const poll = () => {
      const { rigs, activeRigKey } = polling.current;
      for (const rig of rigs) {
        if (rig.unreachable || rig.key === activeRigKey || pending.has(rig.key)) continue;
        pending.add(rig.key);
        rig.client
          .status(rig.rigId, abort.signal)
          .then((status) => ({ status, error: null }))
          .catch((cause: unknown) => ({ status: null, error: cause instanceof Error ? cause.message : String(cause) }))
          .then((next) => {
            if (abort.signal.aborted) return;
            setStatuses((prev) => new Map(prev).set(rig.key, next));
          })
          .finally(() => pending.delete(rig.key));
      }
    };
    poll();
    const timer = setInterval(poll, FLEET_POLL_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [server, enabled, hasRigs]);

  return rigs.map(({ unreachable, ...rig }) => {
    const live = rig.key === activeRigKey && (activeStatus || activeError)
      ? { status: activeStatus, error: activeError }
      : statuses.get(rig.key);
    return {
      ...rig,
      status: unreachable ? null : live?.status ?? null,
      error: unreachable ?? live?.error ?? null,
    };
  });
}
