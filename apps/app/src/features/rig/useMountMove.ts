import type { MountMoveDirection, ObservatoryEquipmentCommand } from "@discovery/protocol/observatory";
import * as React from "react";
import { AppState } from "react-native";

import { useNode } from "../../state/nodeContext";

/** How often a held direction is resent. The node stops the mount 1.2 s after the last one. */
export const MOVE_HEARTBEAT_MS = 400;
/** The longest a single hold keeps the mount moving. */
export const MAX_HOLD_MS = 30_000;

/**
 * Hold-to-move for the mount pad. Commands go out one at a time, in order, so a heartbeat can
 * never land after the release and start the mount again. A heartbeat is skipped while the
 * previous one is still in flight.
 */
export function useMountMove(onError: (text: string) => void) {
  const { client, activeRigId, refreshStatus } = useNode();
  const [held, setHeld] = React.useState<MountMoveDirection | null>(null);
  const heldRef = React.useRef<MountMoveDirection | null>(null);
  const queue = React.useRef<Promise<void>>(Promise.resolve());
  const inFlight = React.useRef(0);
  const timer = React.useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const onErrorRef = React.useRef(onError);
  onErrorRef.current = onError;

  const endHold = React.useCallback(() => {
    clearInterval(timer.current);
    timer.current = undefined;
    heldRef.current = null;
    setHeld(null);
  }, []);

  const enqueue = React.useCallback(
    (command: ObservatoryEquipmentCommand) => {
      inFlight.current += 1;
      queue.current = queue.current.then(async () => {
        try {
          if (!client) return;
          const res = await client.equipmentCommand(command, activeRigId);
          if (!res.ok) {
            // The node has already stopped the mount when a move fails.
            if (command.target === "mountMove" && command.direction) endHold();
            onErrorRef.current(res.detail);
          }
        } catch (cause) {
          if (command.target === "mountMove" && command.direction) endHold();
          onErrorRef.current(cause instanceof Error ? cause.message : String(cause));
        } finally {
          inFlight.current -= 1;
        }
      });
    },
    [client, activeRigId, endHold],
  );

  const release = React.useCallback(() => {
    if (!heldRef.current) return;
    endHold();
    enqueue({ target: "mountMove" });
    void queue.current.then(() => refreshStatus());
  }, [endHold, enqueue, refreshStatus]);

  const press = React.useCallback(
    (direction: MountMoveDirection) => {
      if (heldRef.current === direction) return;
      clearInterval(timer.current);
      heldRef.current = direction;
      setHeld(direction);
      enqueue({ target: "mountMove", direction });
      timer.current = setInterval(() => {
        if (heldRef.current === direction && inFlight.current === 0) {
          enqueue({ target: "mountMove", direction });
        }
      }, MOVE_HEARTBEAT_MS);
    },
    [enqueue],
  );

  // Let go whenever the button might never see the finger lift: leaving the screen, the app
  // going to the background, or (on web) the window losing focus mid-hold. A hold also ends
  // by itself after MAX_HOLD_MS.
  const releaseRef = React.useRef(release);
  releaseRef.current = release;
  React.useEffect(() => {
    const letGo = () => releaseRef.current();
    const app = AppState.addEventListener("change", (state) => {
      if (state !== "active") letGo();
    });
    const win = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
    win?.addEventListener("blur", letGo);
    return () => {
      app.remove();
      win?.removeEventListener("blur", letGo);
      letGo();
    };
  }, []);
  React.useEffect(() => {
    if (!held) return;
    const cap = setTimeout(() => releaseRef.current(), MAX_HOLD_MS);
    return () => clearTimeout(cap);
  }, [held]);

  return { held, press, release };
}
