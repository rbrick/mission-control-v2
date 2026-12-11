import type { ObservatoryEquipmentCommand, ObservatoryStatus } from "@discovery/protocol/observatory";
import * as React from "react";

import { useNode } from "../../state/nodeContext";

/** One thing a device is doing because we asked it to. */
export type Pending = {
  readonly label: string;
  readonly startedAt: number;
  /** Done when this holds for the latest status. Without it, the command's reply settles it. */
  readonly until?: (status: ObservatoryStatus) => boolean;
  readonly timeoutMs: number;
  /** Shown when `until` never held. */
  readonly timeoutText: string;
  readonly progress?: (status: ObservatoryStatus) => number | undefined;
  readonly stop?: ObservatoryEquipmentCommand;
  /** Free-form data a row needs while this runs, e.g. the target position. */
  readonly meta?: unknown;
};

export type SendOptions = Omit<Pending, "startedAt" | "timeoutMs" | "timeoutText"> & {
  readonly timeoutMs?: number;
  readonly timeoutText?: string;
};

type Slot = string; // a device kind, or e.g. "camera:cooler" for a second control on one device

const POLL_WHILE_BUSY_MS = 1_500;
const DONE_FLASH_MS = 1_300;

/**
 * Per-control state for the equipment card: what's in flight, what failed and what just finished.
 * Errors stay on the control that caused them; nothing here changes layout.
 */
export function useEquipmentActions(status: ObservatoryStatus) {
  const { client, activeRigId, refreshStatus } = useNode();
  const [pending, setPending] = React.useState<Readonly<Record<Slot, Pending>>>({});
  const [errors, setErrors] = React.useState<Readonly<Record<Slot, string>>>({});
  const [done, setDone] = React.useState<Readonly<Record<Slot, true>>>({});
  const retries = React.useRef<Record<Slot, () => void>>({});
  const timers = React.useRef<Record<Slot, ReturnType<typeof setTimeout>>>({});

  React.useEffect(() => {
    const own = timers.current;
    return () => Object.values(own).forEach(clearTimeout);
  }, []);

  const clearSlot = React.useCallback((slot: Slot) => {
    setPending((prev) => {
      if (!(slot in prev)) return prev;
      const { [slot]: _, ...rest } = prev;
      return rest;
    });
  }, []);

  const flashDone = React.useCallback((slot: Slot) => {
    setDone((prev) => ({ ...prev, [slot]: true }));
    clearTimeout(timers.current[slot]);
    timers.current[slot] = setTimeout(() => {
      setDone((prev) => {
        const { [slot]: _, ...rest } = prev;
        return rest;
      });
    }, DONE_FLASH_MS);
  }, []);

  const fail = React.useCallback(
    (slot: Slot, text: string) => {
      clearSlot(slot);
      setErrors((prev) => ({ ...prev, [slot]: text }));
    },
    [clearSlot],
  );

  const clearError = React.useCallback((slot: Slot) => {
    setErrors((prev) => {
      if (!(slot in prev)) return prev;
      const { [slot]: _, ...rest } = prev;
      return rest;
    });
  }, []);

  const send = React.useCallback(
    async (slot: Slot, command: ObservatoryEquipmentCommand, options: SendOptions): Promise<boolean> => {
      if (!client) return false;
      const entry: Pending = {
        ...options,
        startedAt: Date.now(),
        timeoutMs: options.timeoutMs ?? 60_000,
        timeoutText: options.timeoutText ?? `${options.label} didn't finish in time`,
      };
      retries.current[slot] = () => void send(slot, command, options);
      clearError(slot);
      setPending((prev) => ({ ...prev, [slot]: entry }));
      try {
        const res = await client.equipmentCommand(command, activeRigId);
        if (!res.ok) {
          fail(slot, res.detail);
          return false;
        }
        if (!options.until) {
          clearSlot(slot);
          flashDone(slot);
        }
        return true;
      } catch (cause) {
        fail(slot, cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        void refreshStatus();
      }
    },
    [client, activeRigId, refreshStatus, clearError, clearSlot, fail, flashDone],
  );

  /** Fire a command that has no running state of its own (e.g. stop). Errors land on `slot`. */
  const fire = React.useCallback(
    async (slot: Slot, command: ObservatoryEquipmentCommand) => {
      if (!client) return;
      try {
        const res = await client.equipmentCommand(command, activeRigId);
        if (!res.ok) setErrors((prev) => ({ ...prev, [slot]: res.detail }));
      } catch (cause) {
        setErrors((prev) => ({ ...prev, [slot]: cause instanceof Error ? cause.message : String(cause) }));
      } finally {
        void refreshStatus();
      }
    },
    [client, activeRigId, refreshStatus],
  );

  const stop = React.useCallback(
    (slot: Slot) => {
      const entry = pending[slot];
      if (!entry?.stop) return;
      clearSlot(slot);
      void fire(slot, entry.stop);
    },
    [pending, clearSlot, fire],
  );

  /** Show an error from work that doesn't go through `send` (e.g. hand moves). */
  const report = React.useCallback((slot: Slot, text: string) => {
    setErrors((prev) => ({ ...prev, [slot]: text }));
  }, []);

  // Settle anything the latest status confirms.
  React.useEffect(() => {
    for (const [slot, entry] of Object.entries(pending)) {
      if (entry.until?.(status)) {
        clearSlot(slot);
        flashDone(slot);
      }
    }
  }, [status, pending, clearSlot, flashDone]);

  // While anything is running: poll faster and time out what never confirms.
  const pendingRef = React.useRef(pending);
  pendingRef.current = pending;
  const statusRef = React.useRef(status);
  statusRef.current = status;
  const busy = Object.values(pending).some((entry) => entry.until);
  React.useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      void refreshStatus();
      // Some checks depend on time or on data outside the status (guider state), so re-check here too.
      for (const [slot, entry] of Object.entries(pendingRef.current)) {
        if (entry.until?.(statusRef.current)) {
          clearSlot(slot);
          flashDone(slot);
        }
      }
      const now = Date.now();
      const expired = Object.entries(pendingRef.current).filter(
        ([, entry]) => entry.until && now - entry.startedAt > entry.timeoutMs,
      );
      if (expired.length === 0) return;
      setPending((prev) => {
        const next = { ...prev };
        for (const [slot] of expired) delete next[slot];
        return next;
      });
      setErrors((prev) => ({ ...prev, ...Object.fromEntries(expired.map(([slot, entry]) => [slot, entry.timeoutText])) }));
    }, POLL_WHILE_BUSY_MS);
    return () => clearInterval(timer);
  }, [busy, refreshStatus, clearSlot, flashDone]);

  const retry = React.useCallback((slot: Slot) => retries.current[slot]?.(), []);
  const canRetry = (slot: Slot) => slot in retries.current;

  return { pending, errors, done, send, fire, stop, retry, canRetry, clearError, report };
}
